import { Schema, model } from "mongoose";
import { DOC_KINDS } from "../utils/eway.js";

export const CONSIGNMENT_STATUSES = ["booked", "in_transit", "delivered", "cancelled"];
const party = new Schema(
  {
    name: { type: String, required: true, trim: true },
    gstin: { type: String, uppercase: true, trim: true },
    phone: String,
    address: String,
    place: String,
    pincode: String,
    stateCode: Number, // GST state code
  },
  { _id: false },
);
const item = new Schema(
  {
    name: { type: String, required: true, trim: true },
    hsn: String,
    quantity: Number,
    unit: String,
    taxableAmount: { type: Number, default: 0 },
    gstRate: { type: Number, default: 0 },
    cessRate: { type: Number, default: 0 },
  },
  { _id: false },
);
const event = new Schema(
  {
    at: { type: Date, default: Date.now },
    by: { type: Schema.Types.ObjectId, ref: "User" },
    action: String,
    note: String,
  },
  { _id: false },
);

// A goods consignment (LR / bilty) and the e-way bill that travels with it.
// ponytail: one invoice (so one e-way bill) per LR; move `invoice`, `items` and `eway` into an array when a client needs clubbing.
const consignmentSchema = new Schema(
  {
    organization: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    lrNumber: { type: String, required: true },
    date: { type: Date, required: true },
    status: { type: String, enum: CONSIGNMENT_STATUSES, default: "booked" },
    consignor: { type: party, required: true },
    consignee: { type: party, required: true },
    items: [item],
    otherCharges: { type: Number, default: 0 },
    invoiceTotal: { type: Number, default: 0 }, // taxable + tax + other charges, kept for filtering
    packages: Number,
    weightKg: Number,
    distanceKm: Number,
    overDimensional: { type: Boolean, default: false },
    invoice: {
      type: { type: String, enum: DOC_KINDS, default: "INV" },
      number: String,
      date: Date,
      supplyType: { type: String, enum: ["O", "I"], default: "O" },
      subSupplyType: { type: Number, default: 1 },
      subSupplyDesc: String,
    },
    vehicle: { type: Schema.Types.ObjectId, ref: "Vehicle", default: null },
    driver: { type: Schema.Types.ObjectId, ref: "Driver", default: null },
    freight: {
      amount: { type: Number, default: 0 },
      advance: { type: Number, default: 0 },
      terms: { type: String, enum: ["paid", "to_pay", "to_be_billed"], default: "to_be_billed" },
    },
    eway: {
      number: String, // issued by the government portal, never by us
      status: { type: String, enum: ["active", "cancelled"] },
      generatedAt: Date,
      validUpto: Date,
      estimated: Boolean, // validUpto was calculated, not copied from the portal
      vehicleNo: String, // vehicle currently on Part B
    },
    dispatchedAt: Date,
    delivery: {
      at: Date,
      receivedBy: String,
      phone: String,
      notes: String,
      by: { type: Schema.Types.ObjectId, ref: "User" },
      photo: { storageKey: { type: String, select: false }, mimeType: String },
    },
    notes: String,
    history: [event],
  },
  { timestamps: true },
);
consignmentSchema.index({ organization: 1, lrNumber: 1 }, { unique: true });
consignmentSchema.index({ organization: 1, status: 1, createdAt: -1 });
consignmentSchema.index({ organization: 1, driver: 1, status: 1 });
consignmentSchema.index({ "eway.validUpto": 1, status: 1 });
consignmentSchema.index(
  { organization: 1, "eway.number": 1 },
  { unique: true, partialFilterExpression: { "eway.number": { $type: "string" } } },
);
export const Consignment = model("Consignment", consignmentSchema);
