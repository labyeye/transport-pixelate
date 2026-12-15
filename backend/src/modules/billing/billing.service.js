import crypto from "crypto";
import { FeePlan } from "../../models/FeePlan.js";
import { PassengerCharge } from "../../models/PassengerCharge.js";
import { Invoice } from "../../models/Invoice.js";
import { Payment } from "../../models/Payment.js";
import { Refund } from "../../models/Refund.js";
import { Passenger } from "../../models/Passenger.js";
import { PassengerAssignment } from "../../models/PassengerAssignment.js";
import { nextSeq } from "../../models/Counter.js";
import { conflict, notFound, badRequest } from "../../utils/errors.js";
import { withResourceLocks, withTransaction } from "../../utils/withTransaction.js";

// ---------------------------------------------------------------------------------------------
// All amounts are integers in minor units (paise). Never use floating point for money here.
// ---------------------------------------------------------------------------------------------

export const periodOk = (p) => /^[\w .-]{1,20}$/.test(p);

const MONTHS = {
  jan: "01", january: "01", feb: "02", february: "02", mar: "03", march: "03",
  apr: "04", april: "04", may: "05", jun: "06", june: "06",
  jul: "07", july: "07", aug: "08", august: "08", sep: "09", sept: "09", september: "09",
  oct: "10", october: "10", nov: "11", november: "11", dec: "12", december: "12",
};

/**
 * BL-07: Normalizes free-text periods (e.g. "2030-04", "April 2030", "2030-05")
 * into canonical keys according to plan frequency (`monthly` -> YYYY-MM, `term` -> YYYY-T1..T4).
 */
export function canonicalPeriodKey(rawPeriod, frequency = "monthly") {
  const s = String(rawPeriod || "").trim();
  const termExplicit =
    s.match(/^(\d{4})[- ]?t(?:erm)?[- ]?([1-4])$/i) ||
    s.match(/^t(?:erm)?[- ]?([1-4])[- ]?(\d{4})$/i);
  if (termExplicit) {
    const year = termExplicit[1].length === 4 ? termExplicit[1] : termExplicit[2];
    const num = termExplicit[1].length === 4 ? termExplicit[2] : termExplicit[1];
    return `${year}-T${num}`;
  }
  let year = null,
    month = null;
  let m = s.match(/^(\d{4})[-/](\d{1,2})$/);
  if (m) {
    year = m[1];
    month = String(Number(m[2])).padStart(2, "0");
  } else if ((m = s.match(/^(\d{1,2})[-/](\d{4})$/))) {
    month = String(Number(m[1])).padStart(2, "0");
    year = m[2];
  } else if ((m = s.match(/^([a-z]+)[-\s]+(\d{4})$/i)) && MONTHS[m[1].toLowerCase()]) {
    month = MONTHS[m[1].toLowerCase()];
    year = m[2];
  } else if ((m = s.match(/^(\d{4})[-\s]+([a-z]+)$/i)) && MONTHS[m[2].toLowerCase()]) {
    year = m[1];
    month = MONTHS[m[2].toLowerCase()];
  }
  if (year && month && Number(month) >= 1 && Number(month) <= 12) {
    if (frequency === "term") {
      const q = Math.ceil(Number(month) / 3);
      return `${year}-T${q}`;
    }
    return `${year}-${month}`;
  }
  return s.toLowerCase().replace(/\s+/g, "-");
}

const inPeriod = (c, period) =>
  (!c.fromPeriod || period >= c.fromPeriod) &&
  (!c.toPeriod || period <= c.toPeriod);

/** Rebuild total/paid/balance/status from the lines, payments and refunds. Safe to call repeatedly. */
export async function recompute(invoiceId, org = null, session = null) {
  const q = Invoice.findOne(org ? { _id: invoiceId, organization: org } : { _id: invoiceId });
  if (session) q.session(session);
  const inv = await q;
  if (!inv) throw notFound("Invoice not found");
  const agg = Payment.aggregate([
    { $match: { organization: inv.organization, invoice: inv._id } },
    {
      $group: {
        _id: null,
        paid: { $sum: "$amount" },
        refunded: { $sum: "$refundedAmount" },
      },
    },
  ]);
  if (session) agg.session(session);
  const [pay] = await agg;
  const raw = inv.lines.reduce((a, l) => a + l.amount, 0);
  inv.total = Math.max(0, raw);
  inv.paid = (pay?.paid ?? 0) - (pay?.refunded ?? 0);
  inv.balance = inv.total - inv.paid;
  if (inv.status !== "void")
    inv.status =
      inv.balance <= 0 ? "paid" : inv.paid > 0 ? "partially_paid" : "issued";
  await inv.save(session ? { session } : {});
  return inv;
}

async function newInvoice(org, data) {
  const seq = await nextSeq(org, "invoice");
  return Invoice.create({
    ...data,
    organization: org,
    number: `INV-${String(seq).padStart(5, "0")}`,
  });
}

/** Choose the fee lines for one passenger: the most specific plan per assignment, plus flat plans once. */
export function pickPlans(assignments, plans) {
  const chosen = new Map();
  for (const a of assignments) {
    const routeId = String(a.route._id ?? a.route);
    const stop = plans.find(
      (p) =>
        p.kind === "stop" &&
        String(p.route) === routeId &&
        ((p.stopId && a.pickupStopId && String(p.stopId) === String(a.pickupStopId)) ||
          p.stopName === a.pickupStop),
    );
    const route = plans.find(
      (p) => p.kind === "route" && String(p.route) === routeId,
    );
    const plan = stop ?? route;
    if (plan) chosen.set(String(plan._id), { plan, routeCode: a.route.code });
  }
  for (const p of plans.filter((x) => x.kind === "flat"))
    chosen.set(String(p._id), { plan: p });
  return [...chosen.values()];
}

/** Discount/surcharge lines for the chosen fees. Percentages apply to the fee subtotal. */
export function chargeLines(feeTotal, charges, period) {
  const lines = [];
  for (const c of charges.filter((x) => x.active && inPeriod(x, period))) {
    const raw =
      c.mode === "percent" ? Math.round((feeTotal * c.value) / 100) : c.value;
    if (raw <= 0) continue;
    lines.push({
      description: c.label,
      kind: c.type,
      amount: c.type === "discount" ? -raw : raw,
      reason: c.reason,
    });
  }
  return lines;
}

/**
 * Bulk-generate invoices for a period. Idempotent per passenger+period (unique key); `preview` writes nothing.
 * Returns what was / would be created and why anyone was skipped.
 */
export async function generateInvoices(
  org,
  { period, dueDate, route, preview = false },
) {
  const [plans, passengers, assignments, charges] = await Promise.all([
    FeePlan.find({
      organization: org,
      active: true,
      archivedAt: null,
      frequency: { $in: ["monthly", "term"] },
    }).lean(),
    Passenger.find({ organization: org, active: true, archivedAt: null })
      .select("name phone guardian")
      .lean(),
    PassengerAssignment.find({ organization: org, active: true })
      .populate("route", "code")
      .lean(),
    PassengerCharge.find({ organization: org, active: true }).lean(),
  ]);
  const byPassenger = new Map();
  for (const a of assignments)
    byPassenger.set(String(a.passenger), [
      ...(byPassenger.get(String(a.passenger)) ?? []),
      a,
    ]);
  const out = { created: [], skipped: [], totalAmount: 0 };
  const invoicesByPassenger = new Map();
  if (passengers.length) {
    const existingAll = await Invoice.find({
      organization: org,
      passenger: { $in: passengers.map((p) => p._id) },
      status: { $ne: "void" },
    })
      .select("passenger billedKeys generatedKey")
      .lean();
    for (const inv of existingAll) {
      const k = String(inv.passenger);
      const list = invoicesByPassenger.get(k);
      if (list) list.push(inv);
      else invoicesByPassenger.set(k, [inv]);
    }
  }
  for (const p of passengers) {
    let mine = byPassenger.get(String(p._id)) ?? [];
    if (route) mine = mine.filter((a) => String(a.route._id) === String(route));
    if (!mine.length) {
      if (!route)
        out.skipped.push({
          passenger: p.name,
          reason: "Not assigned to a route",
        });
      continue;
    }
    const fees = pickPlans(mine, plans);
    if (!fees.length) {
      out.skipped.push({
        passenger: p.name,
        reason: "No fee plan applies to their route or stop",
      });
      continue;
    }
    const candidateKeys = fees.map(
      ({ plan }) => `${p._id}:${plan._id}:${canonicalPeriodKey(period, plan.frequency)}`,
    );
    const canonPeriod = canonicalPeriodKey(period, "monthly");
    const existingInvs = (invoicesByPassenger.get(String(p._id)) ?? []).filter(
      (inv) =>
        (inv.billedKeys ?? []).some((k) => candidateKeys.includes(k)) ||
        inv.generatedKey === `${p._id}:${canonPeriod}` ||
        inv.generatedKey === `${p._id}:${period}`,
    );
    const alreadyBilled = new Set(
      existingInvs.flatMap((inv) => inv.billedKeys ?? []),
    );
    const unbilledFees = fees.filter(({ plan }, idx) => {
      const k = candidateKeys[idx];
      // Also catch legacy invoices generated under generatedKey before billedKeys existed
      return existingInvs.every((e) => !e.billedKeys?.length)
        ? existingInvs.length === 0
        : !alreadyBilled.has(k);
    });
    if (!unbilledFees.length) {
      out.skipped.push({
        passenger: p.name,
        reason: `Already invoiced for ${period}`,
      });
      continue;
    }
    const unbilledKeys = unbilledFees.map(
      ({ plan }) => `${p._id}:${plan._id}:${canonicalPeriodKey(period, plan.frequency)}`,
    );
    const feeLines = unbilledFees.map(({ plan, routeCode }) => ({
      description: routeCode ? `${plan.name} (${routeCode})` : plan.name,
      kind: "fee",
      amount: plan.amount,
      plan: plan._id,
    }));
    const feeTotal = feeLines.reduce((a, l) => a + l.amount, 0);
    const lines = [
      ...feeLines,
      ...chargeLines(
        feeTotal,
        charges.filter((c) => String(c.passenger) === String(p._id)),
        period,
      ),
    ];
    const key = `${p._id}:${canonPeriod}`;
    const total = Math.max(
      0,
      lines.reduce((a, l) => a + l.amount, 0),
    );
    if (preview) {
      out.created.push({ passenger: p.name, total });
      out.totalAmount += total;
      continue;
    }
    try {
      const inv = await newInvoice(org, {
        passenger: p._id,
        billTo: {
          name: p.guardian?.name ?? p.name,
          phone: p.guardian?.phone ?? p.phone,
        },
        period,
        dueDate,
        lines,
        generatedKey: key,
        billedKeys: unbilledKeys,
      });
      await recompute(inv._id, org);
      out.created.push({ passenger: p.name, number: inv.number, total });
      out.totalAmount += total;
    } catch (e) {
      if (e?.code === 11000)
        out.skipped.push({
          passenger: p.name,
          reason: `Already invoiced for ${period}`,
        });
      else throw e;
    }
  }
  return out;
}

export async function createManualInvoice(
  org,
  { passenger, period, dueDate, lines, notes, userId },
) {
  const p = await Passenger.findOne({
    _id: passenger,
    organization: org,
    archivedAt: null,
  });
  if (!p) throw notFound("Passenger not found");
  const inv = await newInvoice(org, {
    passenger: p._id,
    billTo: {
      name: p.guardian?.name ?? p.name,
      phone: p.guardian?.phone ?? p.phone,
    },
    period,
    dueDate,
    notes,
    lines: lines.map((l) => ({ ...l, addedBy: userId })),
  });
  return recompute(inv._id);
}

/**
 * Record money received against an invoice. Manual payments may not exceed the balance; verified provider
 * payments always record (the money has already moved) and surface as credit if the invoice was settled meanwhile.
 */
async function findPrior(org, { invoice, clientRef, razorpayPaymentId }) {
  const or = [];
  if (clientRef) or.push({ clientRef });
  if (razorpayPaymentId) or.push({ razorpayPaymentId });
  return or.length
    ? Payment.findOne({ organization: org, invoice, $or: or })
    : null;
}

export async function recordPayment(
  org,
  {
    invoice,
    amount,
    method,
    reference,
    receivedAt,
    userId,
    source = "manual",
    razorpayOrderId,
    razorpayPaymentId,
    clientRef,
  },
) {
  return withResourceLocks([`${org}:invoice:${invoice}`], () =>
    withTransaction(async (session) => {
      const iq = Invoice.findOne({ _id: invoice, organization: org });
      if (session) iq.session(session);
      const inv = await iq;
      if (!inv) throw notFound("Invoice not found");
      // A retry of something already recorded must succeed with the original, even if the invoice has since been settled.
      const prior = await findPrior(org, {
        invoice: inv._id,
        clientRef,
        razorpayPaymentId,
      });
      if (prior)
        return {
          payment: prior,
          invoice: await recompute(inv._id, org, session),
          duplicate: true,
        };
      if (inv.status === "void") throw conflict("This invoice is void");
      if (!Number.isInteger(amount) || amount < 1)
        throw badRequest("Amount must be positive");
      if (source === "manual" && amount > inv.balance)
        throw conflict(`Amount exceeds the outstanding balance (${inv.balance})`);
      const seq = await nextSeq(org, "receipt");
      let pay;
      try {
        const docs = await Payment.create(
          [
            {
              organization: org,
              number: `RCT-${String(seq).padStart(5, "0")}`,
              invoice: inv._id,
              passenger: inv.passenger,
              amount,
              method,
              reference,
              receivedAt: receivedAt ?? new Date(),
              recordedBy: userId,
              source,
              razorpayOrderId,
              razorpayPaymentId,
              clientRef,
            },
          ],
          session ? { session } : {},
        );
        pay = docs[0];
      } catch (e) {
        if (e?.code === 11000) {
          const eq = Payment.findOne({
            organization: org,
            $or: [
              { razorpayPaymentId: razorpayPaymentId ?? "\0" },
              { clientRef: clientRef ?? "\0" },
            ],
          });
          if (session) eq.session(session);
          const existing = await eq;
          if (existing)
            return {
              payment: existing,
              invoice: await recompute(inv._id, org, session),
              duplicate: true,
            };
        }
        throw e;
      }
      const updated = await recompute(inv._id, org, session);
      if (source === "manual" && updated.balance < 0) {
        const agg = Payment.aggregate([
          { $match: { organization: org, invoice: inv._id, number: { $lte: pay.number } } },
          {
            $group: {
              _id: null,
              net: {
                $sum: { $subtract: ["$amount", { $ifNull: ["$refundedAmount", 0] }] },
              },
            },
          },
        ]);
        if (session) agg.session(session);
        const [upTo] = await agg;
        if ((upTo?.net ?? 0) > updated.total) {
          await Payment.deleteOne({ _id: pay._id }, session ? { session } : {});
          await recompute(inv._id, org, session);
          throw conflict(
            "The invoice was paid by someone else at the same moment; nothing was recorded",
          );
        }
      }
      return { payment: pay, invoice: updated, duplicate: false };
    }),
  );
}

export async function refundPayment(
  org,
  { payment, amount, reason, method, reference, userId },
) {
  return withResourceLocks([`${org}:payment:${payment}`], async () => {
    const pay = await Payment.findOne({ _id: payment, organization: org });
    if (!pay) throw notFound("Payment not found");
    const left = pay.amount - pay.refundedAmount;
    if (amount > left)
      throw conflict(`Only ${left} of this payment can still be refunded`);

    let gatewayStatus = "manual";
    let gatewayRefundId;
    if (pay.source === "razorpay" && pay.razorpayPaymentId) {
      if (!razorpay.configured()) {
        throw conflict("Online payment gateway is not configured to refund this Razorpay payment");
      }
    }

    // Reserve refundedAmount atomically before calling the gateway so concurrent requests cannot double-refund.
    const reserved = await Payment.findOneAndUpdate(
      { _id: pay._id, organization: org, refundedAmount: { $lte: pay.amount - amount } },
      { $inc: { refundedAmount: amount } },
      { new: true },
    );
    if (!reserved)
      throw conflict(
        "This payment was refunded at the same moment; check the refund list",
      );

    if (pay.source === "razorpay" && pay.razorpayPaymentId) {
      try {
        const gw = await razorpay.refundPayment(pay.razorpayPaymentId, {
          amount,
          notes: { reason },
        });
        gatewayRefundId = gw.id;
        gatewayStatus = gw.status === "pending" ? "pending" : "processed";
      } catch (e) {
        await Payment.updateOne(
          { _id: pay._id, organization: org },
          { $inc: { refundedAmount: -amount } },
        );
        throw conflict(`Gateway refund failed: ${e.message}`);
      }
    }

    return withTransaction(async (session) => {
      const docs = await Refund.create(
        [
          {
            organization: org,
            payment: pay._id,
            invoice: pay.invoice,
            amount,
            reason,
            method: pay.source === "razorpay" ? "razorpay" : method,
            reference: gatewayRefundId ?? reference,
            gatewayStatus,
            gatewayRefundId,
            by: userId,
          },
        ],
        session ? { session } : {},
      );
      return { refund: docs[0], invoice: await recompute(pay.invoice, org, session) };
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Razorpay. Credentials come from the server environment only and never reach the browser (except key id).
// ---------------------------------------------------------------------------------------------
let fetchImpl = (...a) => fetch(...a);
export const __setBillingFetch = (f) =>
  (fetchImpl = f ?? ((...a) => fetch(...a)));

export const razorpay = {
  configured: () =>
    !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
  webhookConfigured: () => !!process.env.RAZORPAY_WEBHOOK_SECRET,
  keyId: () => process.env.RAZORPAY_KEY_ID,
  auth: () =>
    "Basic " +
    Buffer.from(
      `${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`,
    ).toString("base64"),
  async createOrder({ amount, currency, receipt }) {
    const res = await fetchImpl("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        Authorization: this.auth(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ amount, currency, receipt, payment_capture: 1 }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok)
      throw new Error(
        `Razorpay error ${res.status}: ${j.error?.description ?? "order failed"}`,
      );
    return j;
  },
  async fetchPayment(id) {
    const res = await fetchImpl(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(id)}`,
      { headers: { Authorization: this.auth() } },
    );
    const j = await res.json().catch(() => ({}));
    if (!res.ok)
      throw new Error(
        `Razorpay error ${res.status}: ${j.error?.description ?? "lookup failed"}`,
      );
    return j;
  },
  async fetchOrderPayments(orderId) {
    const res = await fetchImpl(
      `https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}/payments`,
      { headers: { Authorization: this.auth() } },
    );
    const j = await res.json().catch(() => ({}));
    if (!res.ok)
      throw new Error(
        `Razorpay error ${res.status}: ${j.error?.description ?? "lookup failed"}`,
      );
    return j.items ?? [];
  },
  async refundPayment(paymentId, { amount, notes }) {
    const res = await fetchImpl(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/refund`,
      {
        method: "POST",
        headers: {
          Authorization: this.auth(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ amount, notes }),
      },
    );
    const j = await res.json().catch(() => ({}));
    if (!res.ok)
      throw new Error(
        `Razorpay error ${res.status}: ${j.error?.description ?? "refund failed"}`,
      );
    return j;
  },
};

const hmac = (secret, data) =>
  crypto.createHmac("sha256", secret).update(data).digest("hex");
const safeEq = (a, b) =>
  typeof a === "string" &&
  typeof b === "string" &&
  a.length === b.length &&
  crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Checkout callback signature: HMAC_SHA256(order_id + "|" + payment_id, key_secret). */
export const verifyCheckoutSignature = (orderId, paymentId, signature) =>
  safeEq(
    hmac(process.env.RAZORPAY_KEY_SECRET ?? "", `${orderId}|${paymentId}`),
    signature,
  );
/** Webhook signature: HMAC_SHA256(raw body, webhook secret). Must be computed over the exact bytes received. */
export const verifyWebhookSignature = (rawBody, signature) =>
  !!process.env.RAZORPAY_WEBHOOK_SECRET &&
  safeEq(hmac(process.env.RAZORPAY_WEBHOOK_SECRET, rawBody), signature);
