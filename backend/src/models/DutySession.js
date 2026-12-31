import { Schema, model } from "mongoose";

// One working stretch of a driver or attendant, like a check-in / check-out in NestHR. Started and ended by
// the person themselves; while it is open their phone may share location.
export const MAX_DUTY_MS = 18 * 3_600_000; // forgotten sessions are closed after this
const point = { lat: Number, lng: Number };
const dutySchema = new Schema(
  {
    organization: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    driver: { type: Schema.Types.ObjectId, ref: "Driver", required: true },
    vehicle: { type: Schema.Types.ObjectId, ref: "Vehicle", default: null },
    date: { type: String, required: true }, // YYYY-MM-DD in the organization's timezone
    startedAt: { type: Date, required: true },
    endedAt: { type: Date, default: null },
    startLocation: point,
    endLocation: point,
    km: { type: Number, default: 0 }, // from GPS
    endedBy: { type: String, enum: ["self", "staff", "auto"] },
  },
  { timestamps: true },
);
dutySchema.index({ organization: 1, driver: 1, startedAt: -1 });
// Only one open session per person, even if "Start duty" is tapped twice.
dutySchema.index(
  { driver: 1 },
  { unique: true, partialFilterExpression: { endedAt: null } },
);
export const DutySession = model("DutySession", dutySchema);
