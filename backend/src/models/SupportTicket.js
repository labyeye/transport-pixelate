import { Schema, model } from "mongoose";

export const TICKET_TOPICS = ["trips", "tracking", "vehicles", "drivers", "passengers", "fees", "subscription", "whatsapp", "reports", "login", "mobile app", "other"];
export const TICKET_STATUSES = ["open", "in_progress", "resolved", "closed"];

// A question to the Pixelate Nest support team. Mirrored into the agency dashboard's support inbox.
const schema = new Schema(
  {
    organization: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    submittedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    ticketNumber: { type: String, unique: true },
    subject: { type: String, required: true },
    issueType: { type: String, enum: TICKET_TOPICS, default: "other" },
    priority: { type: String, enum: ["low", "medium", "high", "critical"], default: "medium" },
    description: { type: String, required: true },
    status: { type: String, enum: TICKET_STATUSES, default: "open" },
    replies: [
      {
        user: { type: Schema.Types.ObjectId, ref: "User", default: null }, // null = our support team
        authorName: { type: String, default: "" },
        source: { type: String, enum: ["user", "platform"], default: "user" },
        message: { type: String, required: true },
        createdAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true },
);
schema.index({ organization: 1, createdAt: -1 });
schema.pre("save", function setNumber() {
  this.ticketNumber ??= `NT-${String(this._id).slice(-8).toUpperCase()}`;
});

export const SupportTicket = model("SupportTicket", schema);
