import { Schema, model } from "mongoose";
export const VEHICLE_STATUSES = [
  "available",
  "assigned",
  "on_trip",
  "maintenance",
  "out_of_service",
  "inactive",
];
const docSub = new Schema(
  {
    number: String,
    issueDate: Date,
    expiryDate: Date,
    verified: { type: Boolean, default: false },
  },
  { _id: false },
);
export const PHOTO_LABELS = ["front", "back", "left", "right", "interior", "dashboard", "damage", "other"];
const photoSub = new Schema({
  storageKey: { type: String, select: false }, // never sent to clients
  mimeType: String,
  label: { type: String, enum: PHOTO_LABELS, default: "other" },
  uploadedAt: { type: Date, default: Date.now },
});
photoSub.set("toJSON", { transform: (_d, o) => (delete o.storageKey, o) });
const vehicleSchema = new Schema(
  {
    organization: {
      type: Schema.Types.ObjectId,
      ref: "Organization",
      required: true,
    },
    registrationNumber: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    fleetNumber: { type: String, trim: true },
    category: { type: String, default: "bus" }, // configurable per org: bus, van, car, truck...
    make: String,
    model: String,
    year: Number,
    capacity: { type: Number, min: 1 },
    fuelType: {
      type: String,
      enum: ["diesel", "petrol", "cng", "electric", "hybrid", "other"],
      default: "diesel",
    },
    tankCapacity: Number,
    chassisNumber: { type: String, uppercase: true, trim: true },
    engineNumber: { type: String, uppercase: true, trim: true },
    colour: String,
    bodyType: String,
    payloadKg: Number,
    fastagId: String,
    ownerName: String,
    purchaseDate: Date,
    photos: [photoSub], // the first one is the cover
    odometer: { type: Number, default: 0, min: 0 },
    ownership: {
      type: String,
      enum: ["owned", "leased", "contracted"],
      default: "owned",
    },
    status: { type: String, enum: VEHICLE_STATUSES, default: "available" },
    branch: String,
    assignedDriver: {
      type: Schema.Types.ObjectId,
      ref: "Driver",
      default: null,
    },
    assignedRoute: { type: Schema.Types.ObjectId, ref: "Route", default: null },
    gpsDevice: { provider: String, deviceId: String },
    documents: {
      insurance: docSub,
      registration: docSub,
      fitness: docSub,
      permit: docSub,
      pollution: docSub,
    },
    notes: String,
    assignSeq: { type: Number, default: 0 },
    archivedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
// Registration numbers are unique per organization among non-archived vehicles.
vehicleSchema.index(
  { organization: 1, registrationNumber: 1 },
  { unique: true, partialFilterExpression: { archivedAt: null } },
);
vehicleSchema.index({ organization: 1, status: 1 });
vehicleSchema.index({ organization: 1, assignedDriver: 1 });
export const Vehicle = model("Vehicle", vehicleSchema);
