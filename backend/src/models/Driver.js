import { Schema, model } from "mongoose";
export const DRIVER_STATUSES = [
  "active",
  "on_duty",
  "off_duty",
  "on_leave",
  "suspended",
  "inactive",
];
export const PRIVATE_SECRET = ["aadhaar", "pan", "bankAccount"]; // encrypted at rest
const driverSchema = new Schema(
  {
    organization: {
      type: Schema.Types.ObjectId,
      ref: "Organization",
      required: true,
    },
    user: { type: Schema.Types.ObjectId, ref: "User", default: null },
    staffRole: {
      type: String,
      enum: ["driver", "attendant", "dispatcher", "other"],
      default: "driver",
    },
    name: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    email: { type: String, lowercase: true, trim: true },
    address: String,
    permanentAddress: String,
    alternatePhone: String,
    employeeId: { type: String, trim: true },
    photo: {
      storageKey: { type: String, select: false }, // never sent to clients
      mimeType: String,
      updatedAt: Date,
    },
    dateOfBirth: Date,
    gender: { type: String, enum: ["male", "female", "other", null] },
    bloodGroup: String,
    fatherName: String,
    maritalStatus: { type: String, enum: ["single", "married", "other", null] },
    languages: String,
    experienceYears: Number,
    previousEmployer: String,
    shift: String,
    policeVerification: {
      status: { type: String, enum: ["pending", "verified", "rejected"], default: "pending" },
      date: Date,
    },
    medicalExpiry: Date,
    notes: String,
    // Identity, bank and pay details. Loaded only by the /private endpoints (drivers:private).
    private: {
      type: new Schema(
        {
          aadhaar: String,
          pan: String,
          bankAccount: String,
          bankName: String,
          bankHolder: String,
          ifsc: String,
          uan: String,
          esic: String,
          salaryType: { type: String, enum: ["monthly", "daily", "per_trip", "per_km", null] },
          salaryAmount: Number,
        },
        { _id: false },
      ),
      select: false,
    },
    emergencyContact: { name: String, phone: String, relation: String },
    licence: {
      number: { type: String, uppercase: true, trim: true },
      class: String,
      issueDate: Date,
      authority: String,
      expiryDate: Date,
    },
    joiningDate: Date,
    employmentType: {
      type: String,
      enum: ["employee", "contract"],
      default: "employee",
    },
    status: { type: String, enum: DRIVER_STATUSES, default: "active" },
    branch: String,
    assignedVehicle: {
      type: Schema.Types.ObjectId,
      ref: "Vehicle",
      default: null,
    },
    assignSeq: { type: Number, default: 0 },
    archivedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
driverSchema.index({ organization: 1, status: 1 });
driverSchema.index({ organization: 1, phone: 1 });
driverSchema.index(
  { organization: 1, user: 1 },
  {
    unique: true,
    partialFilterExpression: {
      user: { $type: "objectId" },
      archivedAt: null,
    },
  },
);
driverSchema.index(
  { organization: 1, "licence.number": 1 },
  {
    unique: true,
    partialFilterExpression: {
      "licence.number": { $type: "string" },
      archivedAt: null,
    },
  },
);
export const Driver = model("Driver", driverSchema);
