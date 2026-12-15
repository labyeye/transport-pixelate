import { Schema, model } from "mongoose";

const subscriptionOrderSchema = new Schema(
  {
    organization: {
      type: Schema.Types.ObjectId,
      ref: "Organization",
      required: true,
    },
    orderId: { type: String, required: true, unique: true },
    kind: { type: String, enum: ["renewal", "upgrade"], default: "renewal" },
    tier: { type: String, enum: ["basic", "pro"], required: true },
    vehicles: { type: Number, required: true, min: 1 },
    billingCycle: {
      type: String,
      enum: ["monthly", "yearly"],
      default: "monthly",
    },
    offerCode: String,
    bonusMonths: { type: Number, default: 0 },
    subtotal: { type: Number, required: true },
    gstAmount: { type: Number, required: true },
    amount: { type: Number, required: true },
    rate: { type: Number, required: true },
    status: { type: String, enum: ["created", "paid"], default: "created" },
    razorpayPaymentId: String,
    paidAt: Date,
  },
  { timestamps: true },
);

subscriptionOrderSchema.index({ organization: 1, createdAt: -1 });

export const SubscriptionOrder = model(
  "SubscriptionOrder",
  subscriptionOrderSchema,
);
