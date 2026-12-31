// Offer codes for the plan checkout, managed from the agency dashboard. flatRate is paise in the database, rupees here.
import { Router } from "express";
import { z } from "zod";
import { OfferCode } from "../models/OfferCode.js";
import { validate } from "../middleware/validate.js";
import { ah } from "../utils/asyncHandler.js";
import { badRequest, notFound } from "../utils/errors.js";

const r = Router();
const view = (o) => ({ ...o, flatRate: o.flatRate == null ? null : o.flatRate / 100 });
const fields = z.object({
  description: z.string().trim().max(300),
  discountType: z.enum(["bonus_months", "flat_rate", "percent_off"]),
  bonusMonths: z.coerce.number().int().min(0).max(36),
  flatRate: z.coerce.number().positive().max(100_000).transform((v) => Math.round(v * 100)),
  percentOff: z.coerce.number().min(1).max(100),
  maxUses: z.coerce.number().int().min(1).max(1_000_000),
  isActive: z.boolean(),
  expiresAt: z.coerce.date().nullable(),
}).partial();
const create = fields.extend({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,40}$/, "Use 3 to 40 letters, digits, - or _"),
  discountType: fields.shape.discountType.unwrap(),
});
// The amount that belongs to the offer's type must be there, or the checkout would apply an empty offer.
const NEEDS = { bonus_months: "bonusMonths", flat_rate: "flatRate", percent_off: "percentOff" };
const assertValue = (o) => {
  if (!o[NEEDS[o.discountType]]) throw badRequest(`Enter a value for ${o.discountType.replace("_", " ")}`);
};

r.get("/", ah(async (_req, res) => {
  const offers = await OfferCode.find().sort({ createdAt: -1 }).limit(500).lean();
  res.json({ success: true, data: offers.map(view) });
}));
r.post("/", validate(create), ah(async (req, res) => {
  assertValue(req.body);
  if (await OfferCode.exists({ code: req.body.code })) throw badRequest("This code already exists");
  res.status(201).json({ success: true, data: view((await OfferCode.create(req.body)).toObject()) });
}));
// The code itself never changes: invoices and orders already refer to it.
r.patch("/:id", validate(fields), ah(async (req, res) => {
  const o = await OfferCode.findById(req.params.id);
  if (!o) throw notFound("Offer not found");
  o.set(req.body);
  assertValue(o);
  await o.save();
  res.json({ success: true, data: view(o.toObject()) });
}));
r.delete("/:id", ah(async (req, res) => {
  const o = await OfferCode.findByIdAndDelete(req.params.id).lean();
  if (!o) throw notFound("Offer not found");
  res.json({ success: true });
}));

export default r;
