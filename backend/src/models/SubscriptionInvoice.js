import { Schema, model } from "mongoose";

// One paid NestTransport plan payment (what the organization pays us). Money in integer paise.
const schema = new Schema(
  {
    organization: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    invoiceNumber: { type: String, required: true, unique: true },
    tier: String,
    vehicles: Number,
    billingCycle: String,
    subtotal: Number,
    gstAmount: Number,
    amount: { type: Number, required: true }, // GST included
    paidAt: { type: Date, default: Date.now },
    razorpayOrderId: String,
    razorpayPaymentId: { type: String, unique: true, sparse: true }, // one invoice per payment, even if verify and webhook both fire
  },
  { timestamps: true },
);
export const SubscriptionInvoice = model("SubscriptionInvoice", schema);
