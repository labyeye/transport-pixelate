import { Schema, model } from "mongoose";
// One person's permission for Nesto (AI assistant) to read their data. Only hashes are stored.
// A row starts as a one-time code (60 seconds) and becomes a 30-day connection when Nesto swaps the code.
const nestoGrantSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true },
    // Hash of the stored password hash: a password change ends the connection. Not tokenVersion, because
    // NestTransport raises that on every logout too.
    passwordTag: { type: String, required: true },
    codeHash: String,
    challenge: String,
    tokenHash: String,
    expiresAt: { type: Date, required: true, expires: 0 },
  },
  { timestamps: true },
);
nestoGrantSchema.index({ codeHash: 1 }, { unique: true, sparse: true });
nestoGrantSchema.index({ tokenHash: 1 }, { unique: true, sparse: true });
export const NestoGrant = model("NestoGrant", nestoGrantSchema);
